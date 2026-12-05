import React, { useState, useEffect } from 'react';
import { getAllScholarships } from '../../services/scholarships';
import {
  getFieldsOfStudy,
  getScholarshipCategories,
  createScholarshipCategory,
} from '../../services/categories';
import { BookOpen, Layers, Search, Plus } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';

export default function AdminCategories() {
  const { adminRole } = useAuth();
  const [fieldsList, setFieldsList] = useState([]);
  const [curatedCategories, setCuratedCategories] = useState([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [newCatName, setNewCatName] = useState('');
  const [savingCat, setSavingCat] = useState(false);

  async function loadTaxonomy() {
    setLoading(true);
    try {
      const [scholarships, fields, categories] = await Promise.all([
        getAllScholarships(),
        getFieldsOfStudy(),
        getScholarshipCategories(),
      ]);

      const fieldsWithCount = (fields || []).map((field) => {
        const count = (scholarships || []).filter((s) =>
          Array.isArray(s.fields) && s.fields.some((f) => f.id === field.id || f.slug === field.slug)
        ).length;
        return { ...field, count };
      });

      const catsWithCount = (categories || []).map((cat) => {
        const count = (scholarships || []).filter((s) =>
          Array.isArray(s.categories) && s.categories.some((c) => c.id === cat.id || c.slug === cat.slug)
        ).length;
        return { ...cat, count };
      });

      setFieldsList(fieldsWithCount);
      setCuratedCategories(catsWithCount);
    } catch (err) {
      console.error('Error loading taxonomy:', err);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadTaxonomy();
  }, []);

  async function handleAddCategory(e) {
    e.preventDefault();
    if (!newCatName.trim()) return;
    setSavingCat(true);
    try {
      await createScholarshipCategory({ name: newCatName.trim() });
      setNewCatName('');
      await loadTaxonomy();
    } catch (err) {
      alert(err.message || 'Unable to add category.');
    } finally {
      setSavingCat(false);
    }
  }

  const filteredFields = fieldsList.filter((c) =>
    c.name.toLowerCase().includes(search.toLowerCase()) ||
    (c.description || '').toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold font-heading text-navy-deep">Fields &amp; Categories</h1>
          <p className="text-sm text-slate-500 mt-1">
            Canonical fields of study and curated scholarship categories stored in PostgreSQL.
          </p>
        </div>

        {(adminRole === 'super_admin' || adminRole === 'admin') && (
          <form onSubmit={handleAddCategory} className="flex gap-2">
            <input
              type="text"
              value={newCatName}
              onChange={(e) => setNewCatName(e.target.value)}
              placeholder="New curated category..."
              className="px-3 py-2 rounded-lg border border-slate-200 bg-white text-xs"
            />
            <button
              type="submit"
              disabled={savingCat || !newCatName.trim()}
              className="inline-flex items-center gap-1 px-3 py-2 bg-royal text-white rounded-lg text-xs font-semibold hover:bg-navy-dark disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Category
            </button>
          </form>
        )}
      </div>

      {/* Search Bar */}
      <div className="relative max-w-md">
        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
        <input
          type="text"
          placeholder="Filter disciplines..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full pl-9 pr-4 py-2 bg-white rounded-lg border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-royal/20 focus:border-royal"
        />
      </div>

      {curatedCategories.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-sm font-bold text-navy-deep flex items-center gap-2">
            <Layers className="w-4 h-4 text-royal" />
            Curated Portal Categories ({curatedCategories.length})
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {curatedCategories.map((cat) => (
              <div key={cat.id} className="bg-white p-4 rounded-xl border border-slate-200/80 shadow-xs">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-bold text-navy-deep">{cat.name}</span>
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-royal/10 text-royal">
                    {cat.count}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 line-clamp-2">{cat.description || cat.slug}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Grid of Fields of Study */}
      <div className="space-y-3">
        <h2 className="text-sm font-bold text-navy-deep flex items-center gap-2">
          <BookOpen className="w-4 h-4 text-royal" />
          Academic Fields of Study ({filteredFields.length})
        </h2>
        {loading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {[...Array(6)].map((_, i) => (
              <div key={i} className="h-32 bg-slate-100 rounded-xl animate-pulse"></div>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {filteredFields.map((cat) => (
              <div
                key={cat.id}
                className="bg-white p-5 rounded-xl border border-slate-200/80 shadow-sm hover:border-royal/40 transition-all flex flex-col justify-between"
              >
                <div>
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-mono text-slate-400">{cat.slug}</span>
                    <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700">
                      {cat.count} listings
                    </span>
                  </div>
                  <h3 className="font-bold text-navy-deep text-base mb-1">{cat.name}</h3>
                  <p className="text-xs text-slate-500 leading-relaxed">
                    {cat.description || 'Academic field classification for student matching.'}
                  </p>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export { AdminCategories };
